export function crossSheetPortNets(
  flags: readonly { readonly net: string; readonly sheet?: string | undefined }[],
  sheetCount: number,
  defaultSheet: string
): Set<string> {
  const pages = new Map<string, Set<string>>();
  for (const flag of flags) {
    const sheets = pages.get(flag.net) ?? new Set<string>();
    sheets.add(flag.sheet ?? defaultSheet);
    pages.set(flag.net, sheets);
  }
  return new Set(sheetCount > 1
    ? [...pages].filter(([, sheets]) => sheets.size > 1).map(([net]) => net)
    : []);
}
