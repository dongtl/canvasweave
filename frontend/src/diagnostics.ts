import {t as tr,getLocale} from './i18n.ts';
export type DiagnosticEvent = {
    event: "browser.error" | "browser.unhandled_rejection" | "http.failed" | "react.error";
    message: string;
    requestId?: string;
    path?: string;
    method?: string;
    status?: number;
    durationMs?: number;
    stack?: string;
};
export function validRequestId(value: string): boolean {
    return /^[A-Za-z0-9_-]{1,64}$/.test(value);
}
export function sanitize(value: string): string {
    return value
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1")
        .replace(/(https?:\/\/[^\s?#]+)[?#][^\s)\]}]*/gi, "$1")
        .replace(/(^|[\s(])(\/[^\s?#]+)[?#][^\s)\]}]*/g, "$1$2")
        .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[redacted]")
        .replace(/\b(token|password|secret|api[_-]?key|authorization)=([^\s,;]+)/gi, "$1=[redacted]");
}
export function safePath(path: string): string {
    return sanitize(path.split(/[?#]/, 1)[0]).slice(0, 500);
}
export class Diagnostics {
    private buffer: DiagnosticEvent[] = [];
    private recent = new Map<string, number>();
    private sentAt: number[] = [];
    private send: (event: DiagnosticEvent) => void;
    private now: () => number;
    constructor(send: (event: DiagnosticEvent) => void, now = Date.now) {
        this.send = send;
        this.now = now;
    }
    records(): readonly DiagnosticEvent[] { return [...this.buffer]; }
    recentCount(): number { return this.recent.size; }
    record(input: DiagnosticEvent): void {
        const event: DiagnosticEvent = {
            event: input.event,
            message: sanitize(input.message).slice(0, 500),
            ...(input.requestId && validRequestId(input.requestId) ? { requestId: input.requestId } : {}),
            ...(input.path ? { path: safePath(input.path) } : {}),
            ...(input.method && /^[A-Za-z]{1,12}$/.test(input.method) ? { method: input.method.toUpperCase() } : {}),
            ...(Number.isInteger(input.status) && input.status! >= 0 && input.status! <= 599 ? { status: input.status } : {}),
            ...(Number.isFinite(input.durationMs) && input.durationMs! >= 0 && input.durationMs! <= 86400000 ? { durationMs: Math.round(input.durationMs!) } : {}),
            ...(input.stack ? { stack: sanitize(input.stack).slice(0, 4000) } : {}),
        };
        const time = this.now();
        const key = `${event.event}|${event.message}|${event.path ?? ""}|${event.status ?? ""}`;
        if (time - (this.recent.get(key) ?? -Infinity) < 60000)
            return;
        this.recent.set(key, time);
        for (const [oldKey, oldTime] of this.recent)
            if (time - oldTime >= 60000)
                this.recent.delete(oldKey);
        while (this.recent.size > 100)
            this.recent.delete(this.recent.keys().next().value!);
        this.buffer.push(event);
        if (this.buffer.length > 100)
            this.buffer.shift();
        console.error("[frontend diagnostic]", event);
        this.sentAt = this.sentAt.filter((sent) => time - sent < 60000);
        if (this.sentAt.length >= 20)
            return;
        this.sentAt.push(time);
        try {
            this.send(event);
        }
        catch { /* diagnostics must not interrupt the app */ }
    }
}
export const diagnostics = new Diagnostics((event) => {
    try {
        void fetch("/api/diagnostics/frontend", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(event),
            keepalive: true,
        }).catch(() => { });
    }
    catch { /* avoid recursive reporting */ }
});
export function describeError(value: unknown): {
    message: string;
    stack?: string;
} {
    if (value instanceof Error)
        return { message: value.message, stack: value.stack };
    if (typeof value === "string")
        return { message: value };
    return { message: tr("\u672A\u77E5\u9519\u8BEF") };
}
export function installGlobalDiagnostics(): void {
    window.addEventListener("error", (event) => {
        const detail = describeError(event.error);
        diagnostics.record({ event: "browser.error", message: detail.message || event.message, stack: detail.stack });
    });
    window.addEventListener("unhandledrejection", (event) => {
        const detail = describeError(event.reason);
        diagnostics.record({ event: "browser.unhandled_rejection", ...detail });
    });
}
