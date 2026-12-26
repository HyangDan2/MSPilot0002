export function mentionPattern(names: Iterable<string>) {
  const particles = "에게서|한테서|으로부터|으로서|으로써|이라고|이라도|께서|에게|한테|으로|에서|하고|까지|부터|처럼|이랑|보다|께|과|와|은|는|이|가|을|를|의|에|도|만|랑|로|야";
  const handles = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return handles.length
    ? String.raw`(^|[^\p{L}\p{N}\p{M}_@-])(@(?:${handles.join("|")}))(?=(?:${particles}){0,2}(?![\p{L}\p{N}\p{M}_@-]))`
    : undefined;
}

export function mentionRanges(text: string, source: string) {
  return Array.from(text.matchAll(new RegExp(source, "giu")), (match) => {
    const start = match.index! + match[1].length;
    return { start, end: start + match[2].length, text: match[2] };
  });
}
