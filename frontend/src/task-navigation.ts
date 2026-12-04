/** Keep task navigation in the address bar without changing other page options. */
export function taskFromUrl(href: string): string | null {
  return new URL(href).searchParams.get("task") || null;
}

export function taskUrl(href: string, taskId: string | null): string {
  const url = new URL(href);
  if (taskId) url.searchParams.set("task", taskId);
  else url.searchParams.delete("task");
  return url.href;
}

export function writeTaskUrl(taskId: string | null, mode: "push" | "replace") {
  const next = taskUrl(window.location.href, taskId);
  if (next !== window.location.href) window.history[mode === "push" ? "pushState" : "replaceState"](null, "", next);
}
